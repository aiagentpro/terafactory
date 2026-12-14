# ruleid: ruby-sql-interpolation
User.where("name = '#{params[:name]}'")
sql = "DELETE FROM users WHERE id = #{params[:id]}"
# ruleid: ruby-sql-interpolation
ActiveRecord::Base.connection.execute(sql)
# ok: ruby-sql-interpolation
User.where("name = ?", params[:name])
safe = "SELECT * FROM users"
# ok: ruby-sql-interpolation
User.find_by_sql(safe)
